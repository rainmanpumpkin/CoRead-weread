const RECEIVER = 'http://127.0.0.1:7239'
const READER_ORIGIN = 'https://weread.qq.com'
const sidebarUrl = chrome.runtime.getURL('sidebar.html')
let occasionalNotes

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.warn)

function bookIdFromUrl(url) {
  if (!url?.startsWith(`${READER_ORIGIN}/web/reader/`)) return ''
  return new URL(url).pathname.match(/^\/web\/reader\/([a-z\d_-]+)\/?$/i)?.[1] || ''
}

async function request(path, body) {
  const headers = { 'X-CoRead-Client': 'extension' }
  const options = { headers, signal: AbortSignal.timeout(3_000), credentials: 'omit' }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    options.method = 'POST'
    options.body = JSON.stringify(body)
  }
  const response = await fetch(`${RECEIVER}${path}`, options)
  if (!response.ok) throw new Error(`Receiver returned ${response.status}`)
  return response.json()
}

async function activeTab(windowId) {
  const [tab] = await chrome.tabs.query({ active: true, windowId })
  return tab
}

async function readingTab(windowId) {
  const tab = await activeTab(windowId)
  const bookId = bookIdFromUrl(tab?.url)
  return bookId ? { tab, bookId } : null
}

async function handleMessage(message, sender) {
  if (sender.url === sidebarUrl) {
    if (message.action === 'state') {
      const reader = await readingTab(message.windowId)
      const bookId = reader?.bookId || ''
      const state = await request(`/state?bookId=${encodeURIComponent(bookId)}`)
      return { ...state, bookId }
    }
    if (message.action === 'settings') {
      const result = await request('/settings', { enabled: message.enabled })
      occasionalNotes = message.enabled
      return result
    }
    if (message.action === 'chat') {
      const reader = await readingTab(message.windowId)
      if ((reader?.bookId || '') !== message.bookId) return null
      const context = reader && await chrome.tabs.sendMessage(reader.tab.id, { action: 'readingContext' }).catch(() => null)
      return request('/chat', { ...context, bookId: reader?.bookId, id: message.id, content: message.content })
    }
    if (message.action === 'retry') {
      const reader = await readingTab(message.windowId)
      if ((reader?.bookId || '') !== message.bookId) return null
      return request('/retry', { requestId: message.requestId, bookId: message.bookId })
    }
    return null
  }

  const bookId = bookIdFromUrl(sender.url)
  if (!bookId || sender.frameId !== 0 || !sender.tab?.id) return null
  if (message.action === 'annotation') return request('/annotation', { ...message.data, bookId })
  if (message.action === 'reading') {
    if (occasionalNotes === undefined) occasionalNotes = (await request('/settings')).enabled
    if (!occasionalNotes) return { ignored: true }
    const [window, tab] = await Promise.all([
      chrome.windows.get(sender.tab.windowId),
      activeTab(sender.tab.windowId),
    ])
    const active = message.data.active && window.focused && tab?.id === sender.tab.id
    return request('/reading', { ...message.data, bookId, active, tabId: sender.tab.id })
  }
  return null
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.action === 'openPanel' && bookIdFromUrl(sender.url) && sender.frameId === 0 && sender.tab?.id) {
    chrome.sidePanel.open({ tabId: sender.tab.id }).catch(console.warn)
    return
  }
  handleMessage(message, sender)
    .then(data => respond({ ok: Boolean(data), data }))
    .catch(() => respond({ ok: false }))
  return true
})
