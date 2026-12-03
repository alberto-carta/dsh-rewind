/**
 * dsh-rewind — Client half.
 *
 * Replaces the `user` Chat node renderer to add an "edit this message" action.
 * The message bubble itself is still the host's own content factory, so text,
 * attachments, images and references keep their shipped rendering; only the
 * row wrapper and the new controls belong to this plugin.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-rewind',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dsh-rewind'

    const DICT = {
      edit: 'Edit this message',
      copy: 'Copy',
      send: 'Continue from here',
      cancel: 'Cancel',
      confirmTitle: 'Restart from here?',
      confirmBody: 'Everything below this message stays in the original conversation, which remains in the sidebar. A new branch continues from this point.',
      confirmFiles: 'These files changed after this point and will be reverted:',
      confirmNoFiles: 'No file changes were recorded, so only the conversation continues.',
      confirmUnavailable: 'File history is not available for this point, so only the conversation continues.',
      revert: 'Revert and continue',
      keep: 'Keep files and continue',
      sending: 'Checking…',
      restarted: 'Restarted from this message.',
      failed: 'Could not restart: {message}',
      firstTurn: 'The first message cannot be restarted this way.',
      empty: 'The message is empty.',
      more: 'and {count} more',
    }

    const rowStyle = {
      display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '6px',
    }
    const barStyle = {
      display: 'flex', alignItems: 'center', gap: '8px',
      fontSize: '11px', lineHeight: '16px', color: 'inherit', opacity: 0.65,
    }
    const panelStyle = {
      display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'stretch',
      maxWidth: '100%', padding: '10px 12px', borderRadius: '10px', fontSize: '12px',
      lineHeight: '18px', textAlign: 'left',
      border: '1px solid color-mix(in srgb, currentColor 22%, transparent)',
      background: 'color-mix(in srgb, currentColor 5%, transparent)',
    }
    const buttonStyle = {
      font: 'inherit', fontSize: '12px', lineHeight: '18px', cursor: 'pointer',
      padding: '3px 10px', borderRadius: '7px',
      border: '1px solid color-mix(in srgb, currentColor 25%, transparent)',
      background: 'transparent', color: 'inherit',
    }
    const primaryStyle = {
      ...buttonStyle,
      background: 'color-mix(in srgb, currentColor 14%, transparent)',
      fontWeight: 500,
    }
    const inputStyle = {
      font: 'inherit', fontSize: '13px', lineHeight: '20px', color: 'inherit',
      width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: '10px',
      resize: 'vertical', minHeight: '56px',
      border: '1px solid color-mix(in srgb, currentColor 25%, transparent)',
      background: 'color-mix(in srgb, currentColor 4%, transparent)',
    }

    /** Split durable content blocks the way the shipped bubble does. */
    function contentParts(content) {
      const texts = []
      const attachments = []
      const rest = []
      for (const block of Array.isArray(content) ? content : []) {
        const value = block
        if (value && value.type === 'text' && typeof value.text === 'string') texts.push(value.text)
        else if (value && value.type === 'image' && value.attachment !== undefined) {
          attachments.push({ type: 'image', image: { attachment: value.attachment } })
        } else if (value && value.type === 'file' && value.attachment !== undefined) {
          attachments.push({ type: 'file', file: value.attachment })
        } else rest.push(block)
      }
      return { text: texts.join(''), attachments, rest }
    }

    function clockLabel(time) {
      if (typeof time !== 'number') return ''
      return new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'uiWorkspace', 'remote', 'remote.session'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: DICT }))

        const post = async (method, payload) => {
          const response = await fetch(new URL(`dsh-rewind/api/${method}`, document.baseURI), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          const data = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
          if (response.ok !== true || data.ok !== true) throw new Error(data.error ?? `HTTP ${response.status}`)
          return data
        }

        function UserRowWithEdit(props) {
          const { node, renderFactorySlot, renderSlotChain, loadImage, sessionId } = props
          const t = typeof props.t === 'function' ? props.t : (key) => key
          const data = node.data ?? {}
          const turn = node.location && typeof node.location.turn === 'number' ? node.location.turn : undefined

          const parts = React.useMemo(() => contentParts(data.content), [data.content])
          const prepared = React.useMemo(() => ({
            text: parts.text,
            attachments: parts.attachments,
            extraBlocks: parts.rest,
            ...(data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels }),
          }), [parts, data.referenceLabels])
          const facts = React.useMemo(() => ({
            ...(data.referenceLabels === undefined ? {} : { sessionLabels: data.referenceLabels }),
            ...(data.skillNames === undefined ? {} : { skillNames: data.skillNames }),
          }), [data.referenceLabels, data.skillNames])

          const [mode, setMode] = React.useState('idle')
          const [text, setText] = React.useState('')
          const [files, setFiles] = React.useState([])
          const [checkpoint, setCheckpoint] = React.useState(true)
          const [error, setError] = React.useState('')
          const [busy, setBusy] = React.useState(false)
          const [hover, setHover] = React.useState(false)

          const reset = () => {
            setMode('idle'); setError(''); setBusy(false); setFiles([]); setCheckpoint(true)
          }

          const begin = () => {
            setText(prepared.text)
            setError('')
            setMode('edit')
          }

          const check = async () => {
            if (text.trim() === '') { setError(t('empty')); return }
            if (turn === undefined) { setError(t('firstTurn')); return }
            setBusy(true); setError('')
            try {
              const preview = await post('preview', { sessionId, turn })
              setFiles(Array.isArray(preview.files) ? preview.files : [])
              setCheckpoint(preview.available === true)
              setMode('confirm')
            } catch (caught) {
              setError(t('failed', { message: String(caught?.message ?? caught) }))
            } finally {
              setBusy(false)
            }
          }

          const confirm = async (revert) => {
            setBusy(true); setError('')
            try {
              const result = await post('restart', { sessionId, turn, revert })
              const requestId = globalThis.crypto?.randomUUID?.() ?? `rewind-${Date.now()}`
              await ctx.remote.session.prompt({
                requestId,
                sessionId: result.childId,
                mode: 'queue',
                content: [{ type: 'text', text }],
              }, new AbortController().signal)
              ctx.uiWorkspace.openSession(result.childId)
              reset()
            } catch (caught) {
              setError(t('failed', { message: String(caught?.message ?? caught) }))
              setBusy(false)
            }
          }

          let content = null
          if (mode === 'idle' && typeof renderFactorySlot === 'function') {
            try {
              content = renderFactorySlot('conversation.chat.user.content', {
                content: prepared, loadImage, facts, interactive: true,
              })
            } catch {
              content = null
            }
          }
          const textFallback = mode === 'idle' && content == null && prepared.text !== ''
            ? h('div', {
              style: {
                padding: '8px 12px', borderRadius: '14px', whiteSpace: 'pre-wrap',
                background: 'color-mix(in srgb, currentColor 8%, transparent)',
              },
            }, prepared.text)
            : null

          const editor = mode === 'edit'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', width: '100%', alignItems: 'flex-end' } },
              h('textarea', {
                style: inputStyle,
                value: text,
                rows: Math.min(14, Math.max(2, text.split('\n').length)),
                onChange: event => { setText(event.target.value) },
                onKeyDown: (event) => {
                  if (event.key === 'Escape') reset()
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void check()
                },
                autoFocus: true,
              }),
              h('div', { style: { ...barStyle, opacity: 0.9 } },
                h('button', { type: 'button', style: buttonStyle, onClick: reset, disabled: busy }, t('cancel')),
                h('button', {
                  type: 'button', style: primaryStyle, onClick: () => { void check() }, disabled: busy,
                }, busy ? t('sending') : t('send')),
              ),
            )
            : null

          const dialog = mode === 'confirm'
            ? h('div', { style: panelStyle },
              h('div', { style: { fontWeight: 600 } }, t('confirmTitle')),
              h('div', null, t('confirmBody')),
              checkpoint
                ? (files.length === 0
                  ? h('div', null, t('confirmNoFiles'))
                  : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                    h('div', null, t('confirmFiles')),
                    h('div', {
                      style: {
                        maxHeight: '150px', overflowY: 'auto', fontFamily: 'monospace', fontSize: '11px',
                        display: 'flex', flexDirection: 'column', gap: '2px',
                      },
                    },
                    files.slice(0, 100).map(file => h('div', { key: file.path },
                      `${file.status} ${file.path}`)),
                    files.length > 100
                      ? h('div', { style: { opacity: 0.7 } }, t('more', { count: files.length - 100 }))
                      : null),
                  ))
                : h('div', null, t('confirmUnavailable')),
              error === '' ? null : h('div', { style: { opacity: 0.9 } }, error),
              h('div', { style: { ...barStyle, opacity: 0.9, justifyContent: 'flex-end' } },
                h('button', { type: 'button', style: buttonStyle, onClick: reset, disabled: busy }, t('cancel')),
                files.length > 0 && checkpoint
                  ? h('button', {
                    type: 'button', style: buttonStyle, onClick: () => { void confirm(true) }, disabled: busy,
                  }, busy ? t('sending') : t('revert'))
                  : null,
                h('button', {
                  type: 'button', style: primaryStyle, onClick: () => { void confirm(false) }, disabled: busy,
                }, files.length > 0 && checkpoint ? t('keep') : t('send')),
              ),
            )
            : null

          const actions = mode === 'idle' && (prepared.text !== '' || turn !== undefined)
            ? h('div', { style: { ...barStyle, transition: 'opacity 120ms' } },
              h('span', { style: { opacity: 0.6 } }, clockLabel(data.time)),
              h('span', {
                style: { display: 'inline-flex', gap: '6px', opacity: hover ? 1 : 0, transition: 'opacity 120ms' },
              },
              prepared.text === '' ? null : h('button', {
                type: 'button',
                style: { ...buttonStyle, padding: '1px 8px' },
                onClick: () => { void navigator.clipboard?.writeText(prepared.text) },
              }, t('copy')),
              turn === undefined ? null : h('button', {
                type: 'button',
                style: { ...buttonStyle, padding: '1px 8px' },
                onClick: begin,
                title: t('edit'),
              }, t('edit')),
              ),
            )
            : null

          return h('div', {
            style: rowStyle,
            onMouseEnter: () => { setHover(true) },
            onMouseLeave: () => { setHover(false) },
          },
          typeof renderSlotChain === 'function'
            ? renderSlotChain('conversation.chat.user.before', { source: data.source, kind: node.kind }, { fallback: null })
            : null,
          mode === 'idle' ? (content ?? textFallback) : null,
          editor,
          dialog,
          error !== '' && mode === 'edit' ? h('div', { style: { fontSize: '11px', opacity: 0.9 } }, error) : null,
          actions,
          )
        }

        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
          name: 'conversation.chat.node',
          key: 'user',
          priority: 100,
          locale: NS,
          children: { 'conversation.chat.user.before': { kind: 'chain', scope: 'session' } },
        }, UserRowWithEdit))
      },
    }
  },
})
