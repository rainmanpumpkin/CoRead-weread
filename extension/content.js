const readerPath = /^\/web\/reader\/[^/]+\/?$/
const toolbarSelector = '.reader_toolbar_itemContainer'
const viewId = crypto.randomUUID()
let pageRevision = 0
let lastContext = ''
let lastScroll = -1
let readingTimer
let popup
let pendingCopy
let selectionRevision = 0

function readingContext() {
  const chapter = [...document.querySelectorAll([
    '.readerChapterTitleWrap_title', '.renderTargetPageInfo_header_chapterTitle', '[class*="chapterTitle"]',
  ].join(', '))].find(element => element.getClientRects().length && element.textContent.trim())
  return {
    bookTitle: document.querySelector('.readerTopBar_title')?.textContent.trim() || document.title,
    chapter: chapter?.textContent.trim() || '',
    chapterUid: location.hash.slice(1),
  }
}

function selectionView() {
  const context = readingContext()
  return { context, key: JSON.stringify([selectionRevision, location.pathname, context.chapterUid, context.chapter]) }
}

async function sendMessage(message) {
  // Chrome can invalidate this content script while the reader tab stays open.
  try { return await globalThis.chrome?.runtime?.sendMessage(message) } catch { return null }
}

const reloadHint = 'CoRead 已重新加载，请刷新阅读页后再选段。'

globalThis.chrome?.runtime?.onMessage?.addListener((message, sender, respond) => {
  if (message.action === 'readingContext' && readerPath.test(location.pathname)) {
    respond({ ...readingContext(), view: `${viewId}:${selectionRevision}:${pageRevision}` })
  }
})

function postReading() {
  const context = readingContext()
  const key = `${location.pathname}:${context.chapter}:${context.chapterUid}`
  if (key !== lastContext) {
    pageRevision++
    lastContext = key
  }
  const data = {
    ...context, location: `${viewId}:${pageRevision}`,
    active: document.visibilityState === 'visible' && readerPath.test(location.pathname),
  }
  void sendMessage({ action: 'reading', data })
}

function readingChanged() {
  pageRevision++
  clearTimeout(readingTimer)
  readingTimer = setTimeout(postReading, 250)
}

document.addEventListener('visibilitychange', postReading)
window.addEventListener('hashchange', readingChanged)
window.navigation?.addEventListener('currententrychange', event => {
  if (!event.from?.url) return
  const before = new URL(event.from.url)
  if (before.pathname !== location.pathname || before.hash !== location.hash) selectionRevision++
})
window.addEventListener('pagehide', () => {
  selectionRevision++
  void sendMessage({ action: 'reading', data: { active: false } })
})
document.addEventListener('click', event => {
  if (event.target.closest?.('.renderTarget_pager_button, .readerControls_item.catalog')) readingChanged()
}, true)
document.addEventListener('keydown', event => {
  if (event.target.closest?.('input, textarea, [contenteditable]')) return
  if (['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) readingChanged()
})
document.addEventListener('scroll', event => {
  const reader = event.target === document || event.target.closest?.('.readerChapterContent')
  if (!reader) return
  const offset = event.target === document ? window.scrollY : event.target.scrollTop
  if (Math.abs(offset - lastScroll) < 24) return
  lastScroll = offset
  readingChanged()
}, { capture: true, passive: true })

function removePopup() {
  popup?.remove()
  popup = null
}

function showAnnotationPopup(anchor, selectedText, view) {
  removePopup()
  const { context } = view
  let draft
  let busy = false
  let captured = false
  const panel = document.createElement('div')
  popup = panel
  panel.id = 'coread-popup'
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', '分享选段')
  const rect = anchor.getBoundingClientRect()
  Object.assign(panel.style, {
    position: 'fixed', left: `${Math.max(8, Math.min(rect.left, innerWidth - 330))}px`,
    top: `${Math.max(8, Math.min(rect.bottom + 8, innerHeight - 250))}px`,
    width: 'min(320px, calc(100vw - 16px))', boxSizing: 'border-box', zIndex: 2147483647,
    color: '#222', background: '#fff', border: '1px solid #ddd', borderRadius: '9px', padding: '12px',
    font: '14px/1.5 system-ui, sans-serif', boxShadow: '0 4px 16px #0002',
  })
  panel.innerHTML = `
    <p style="margin:0 0 8px;max-height:100px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere"></p>
    <textarea aria-label="你的想法" placeholder="写下你的想法（可选）" maxlength="4000" rows="2"
      style="width:100%;box-sizing:border-box;padding:6px;font:inherit;resize:vertical"></textarea>
    <p class="coread-target" style="font-size:12px;color:#555;margin:4px 0"></p>
    <div role="status" style="font-size:12px;color:#555"></div>
    <div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;margin-top:6px">
      <button type="button">加入角色参考</button><button type="button">取消</button><button type="button">发送</button>
    </div>`
  panel.querySelector('p').textContent = selectedText
  const note = panel.querySelector('textarea')
  const targetLabel = panel.querySelector('.coread-target')
  const status = panel.querySelector('[role="status"]')
  const [capture, cancel, send] = panel.querySelectorAll('button')
  function stillSelected() {
    if (view.key === selectionView().key) return true
    status.textContent = '阅读位置已切换，请重新选段。'
    capture.disabled = send.disabled = true
    return false
  }
  function cancelPopup() {
    removePopup()
    if (anchor.isConnected && anchor.getClientRects().length) anchor.focus({ preventScroll: true })
  }
  function setBusy(value) {
    busy = value
    send.disabled = value
    capture.disabled = value || captured
    note.readOnly = value
  }
  function showTarget(name) {
    if (targetLabel) targetLabel.textContent = [name, context.chapter].filter(Boolean).join(' · ')
  }
  showTarget()
  cancel.addEventListener('click', cancelPopup)
  panel.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    event.stopPropagation()
    cancelPopup()
  })
  capture.addEventListener('click', async () => {
    if (busy || captured || !stillSelected()) return
    setBusy(true)
    const reply = await sendMessage({ action: 'captureCharacterReference', data: { ...context, selectedText } })
    captured = reply?.ok && !reply.data.limit
    setBusy(false)
    status.textContent = !reply?.ok ? (globalThis.chrome?.runtime?.id ? '加入失败，请重试。' : reloadHint) : reply.data.limit
      ? '已收集 4 段，可在角色设定中移除。' : `已收集 ${reply.data.count} 段角色参考。`
  })
  send.addEventListener('click', async () => {
    if (busy || !stillSelected()) return
    void sendMessage({ action: 'openPanel' })
    setBusy(true)
    status.textContent = '正在发送…'
    try {
      const userNote = note.value.trim()
      if (draft && draft.userNote !== userNote) {
        const previous = await sendMessage({ action: 'annotationStatus', id: draft.id })
        if (!previous?.ok) return showSendError(previous)
        draft = undefined
        showTarget()
        status.textContent = previous.data.accepted ? '原选段已接收。可再次点击发送这条新附言。'
          : '暂未查到原选段。可再次点击发送修改后的选段。'
        return
      }
      if (!draft) {
        const target = await sendMessage({ action: 'annotationTarget' })
        if (!target?.ok) return showSendError(target)
        if (popup !== panel || !stillSelected()) return
        draft = { ...context, id: crypto.randomUUID(), selectedText, userNote, characterId: target.data.id }
        showTarget(target.data.name)
      }
      if (popup !== panel || !stillSelected()) return
      const reply = await sendMessage({ action: 'annotation', data: draft })
      if (reply?.ok) {
        if (popup === panel) {
          if (document.hasFocus?.() && panel.contains(document.activeElement)) cancelPopup()
          else removePopup()
        }
      } else showSendError(reply)
    } finally {
      setBusy(false)
      if (popup === panel) stillSelected()
    }
  })
  function showSendError(reply) {
    if (reply?.status === 401) status.textContent = '请在侧栏的「连接设置」完成配对，再回到这里发送。选段和想法已保留。'
    else if (reply?.status === 412) status.textContent = '请启动与接收端配套的共读助手。选段和想法已保留。'
    else if (reply?.status === 426) status.textContent = '请启动与扩展配套的接收端。选段和想法已保留。'
    else status.textContent = globalThis.chrome?.runtime?.id ? '发送结果未确认。选段和想法已保留，可再次发送确认。' : reloadHint
  }
  document.body.appendChild(panel)
  note.focus()
}

window.addEventListener('message', event => {
  if (event.source !== window || event.origin !== location.origin || event.data?.type !== 'coread:selection') return
  if (pendingCopy && event.data.requestId === pendingCopy.id && typeof event.data.text === 'string') {
    pendingCopy.finish(event.data.text)
  }
})

function captureSelection() {
  const selected = document.getSelection()?.toString().trim()
  if (selected) return Promise.resolve(selected)
  return new Promise(resolve => {
    const id = crypto.randomUUID()
    const finish = text => {
      clearTimeout(timeout)
      pendingCopy = null
      resolve(text.trim())
    }
    const timeout = setTimeout(() => finish(''), 300)
    pendingCopy = { id, finish }
    window.dispatchEvent(new CustomEvent('coread:copy-selection', { detail: id }))
  })
}

function addPassageButton() {
  if (!readerPath.test(location.pathname)) return
  const toolbar = [...document.querySelectorAll(toolbarSelector)].find(element => element.getClientRects().length)
  if (!toolbar || toolbar.querySelector('.coread-toolbar-btn')) return
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'toolbarItem coread-toolbar-btn'
  button.textContent = '共读'
  button.style.cssText = 'border:0;background:none;color:inherit;font:inherit;cursor:pointer;padding:8px;'
  button.addEventListener('pointerdown', event => event.preventDefault())
  button.addEventListener('click', async event => {
    event.stopPropagation()
    if (pendingCopy) return
    const view = selectionView()
    const selectedText = await captureSelection()
    if (selectedText && view.key === selectionView().key) showAnnotationPopup(button, selectedText.slice(0, 4_000), view)
    else {
      button.textContent = '请重新选段'
      setTimeout(() => { button.textContent = '共读' }, 2_000)
    }
  })
  toolbar.appendChild(button)
}

const observer = new MutationObserver(addPassageButton)
observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'] })
addPassageButton()
setInterval(() => {
  if (document.visibilityState === 'visible' && readerPath.test(location.pathname)) postReading()
}, 2_000)
