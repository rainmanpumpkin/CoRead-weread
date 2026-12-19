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
  if (message.action === 'readingContext' && readerPath.test(location.pathname)) respond(readingContext())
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
  const id = crypto.randomUUID()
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
    <div role="status" style="font-size:12px;color:#555"></div>
    <div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;margin-top:6px">
      <button type="button">加入角色参考</button><button type="button">取消</button><button type="button">发送</button>
    </div>`
  panel.querySelector('p').textContent = selectedText
  const note = panel.querySelector('textarea')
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
    if (anchor.isConnected && anchor.getClientRects().length) anchor.focus()
  }
  cancel.addEventListener('click', cancelPopup)
  panel.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    event.stopPropagation()
    cancelPopup()
  })
  capture.addEventListener('click', async () => {
    if (!stillSelected()) return
    capture.disabled = send.disabled = true
    const reply = await sendMessage({ action: 'captureCharacterReference', data: { ...context, selectedText } })
    capture.disabled = send.disabled = false
    status.textContent = !reply?.ok ? (globalThis.chrome?.runtime?.id ? '加入失败，请重试。' : reloadHint) : reply.data.limit
      ? '已收集 4 段，可在角色设定中移除。' : `已收集 ${reply.data.count} 段角色参考。`
    if (reply?.ok && !reply.data.limit) capture.disabled = true
  })
  send.addEventListener('click', async () => {
    if (!stillSelected()) return
    void sendMessage({ action: 'openPanel' })
    send.disabled = true
    note.readOnly = true
    status.textContent = '正在发送…'
    const data = { ...context, id, selectedText, userNote: note.value.trim() }
    const reply = await sendMessage({ action: 'annotation', data })
    if (reply?.ok) {
      if (popup === panel) removePopup()
      return
    }
    if (reply?.status === 401) status.textContent = '请在侧栏的「连接设置」完成配对，再回到这里发送。选段和想法已保留。'
    else status.textContent = globalThis.chrome?.runtime?.id ? '发送失败，请确认 CoRead 已启动后重试' : reloadHint
    send.disabled = false
    note.readOnly = false
  })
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
