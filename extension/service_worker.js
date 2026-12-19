const RECEIVER = 'http://127.0.0.1:7239'
const READER_ORIGIN = 'https://weread.qq.com'
const sidebarUrl = chrome.runtime.getURL('sidebar.html')
let occasionalNotes
let settingsRead
let settingsWrite = Promise.resolve()
let captureWrite = Promise.resolve()
let exchangesWrite = Promise.resolve()

function captureKey(windowId) { return `characterReferences:${windowId}` }
const exchangesKey = windowId => `readerExchanges:${windowId}`

async function exchanges(windowId) {
  const key = exchangesKey(windowId)
  const entries = (await chrome.storage.session.get(key))[key] || []
  return entries.filter(entry => Date.now() - entry.at < 60 * 60_000)
}

function updateExchanges(windowId, change) {
  const update = exchangesWrite.then(async () => {
    const current = await exchanges(windowId)
    await chrome.storage.session.set({ [exchangesKey(windowId)]: change(current).slice(-32) })
  })
  exchangesWrite = update.catch(() => {})
  return update
}

function rememberExchange(windowId, bookId, tabId, requestId) {
  return updateExchanges(windowId, entries => [...entries.filter(entry => entry.requestId !== requestId),
    { bookId, tabId, requestId, at: Date.now() }])
}

async function captures(windowId) {
  const key = captureKey(windowId)
  return (await chrome.storage.session.get(key))[key] || []
}

function updateCaptures(windowId, change) {
  const update = captureWrite.then(async () => {
    const current = await captures(windowId)
    const entries = change(current)
    if (entries !== current) await chrome.storage.session.set({ [captureKey(windowId)]: entries })
    return { entries, changed: entries !== current }
  })
  captureWrite = update.catch(() => {})
  return update
}

chrome.windows.onRemoved.addListener(windowId => {
  captureWrite = captureWrite.then(() => chrome.storage.session.remove(captureKey(windowId))).catch(() => {})
  exchangesWrite = exchangesWrite.then(() => chrome.storage.session.remove(exchangesKey(windowId))).catch(() => {})
})

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.warn)

function bookIdFromUrl(url) {
  if (!url?.startsWith(`${READER_ORIGIN}/web/reader/`)) return ''
  return new URL(url).pathname.match(/^\/web\/reader\/([a-z\d_-]+)\/?$/i)?.[1] || ''
}

async function request(path, body, timeout = 3_000) {
  const { authToken } = await chrome.storage.local.get('authToken')
  const headers = { 'X-CoRead-Client': 'extension' }
  if (authToken) headers['X-CoRead-Token'] = authToken
  const options = { headers, signal: AbortSignal.timeout(timeout), credentials: 'omit', redirect: 'error' }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    options.method = 'POST'
    options.body = JSON.stringify(body)
  }
  const response = await fetch(`${RECEIVER}${path}`, options)
  if (!response.ok) throw Object.assign(new Error(`Receiver returned ${response.status}`), { status: response.status })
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

function readingContext(reader) {
  return reader && chrome.tabs.sendMessage(reader.tab.id, { action: 'readingContext' }).catch(() => null)
}

function sameChapter(left, right) {
  return Boolean(left && right && (right.chapter || right.chapterUid) &&
    left.chapter === right.chapter && left.chapterUid === right.chapterUid && (right.chapterUid || left.view === right.view))
}

function incompatible() { return Object.assign(new Error('Receiver version mismatch'), { status: 426 }) }

async function receiptRequest(path, body) {
  const receipt = await request(path, body).catch(error => {
    if (error.status === 404) throw incompatible()
    throw error
  })
  if (receipt.protocol !== 2) throw incompatible()
  return receipt
}

async function sendStatus(kind, id) {
  return receiptRequest(`/request-status?${new URLSearchParams({ kind, id })}`)
}

async function handleMessage(message, sender) {
  if (sender.url === sidebarUrl) {
    if (message.action === 'version') return { version: chrome.runtime.getManifest().version, protocol: 2 }
    if (message.action === 'state') {
      const reader = await readingTab(message.windowId)
      const bookId = reader?.bookId || ''
      const query = new URLSearchParams({ bookId, exchangeState: '1' })
      if (typeof message.historyRevision === 'string') {
        query.set('historyRevision', message.historyBookId === bookId ? message.historyRevision : '')
      }
      const [context, state] = await Promise.all([readingContext(reader), request(`/state?${query}`)])
      if (state.protocol !== 2) throw incompatible()
      await exchangesWrite
      const initiated = (await exchanges(message.windowId).catch(() => [])).filter(entry => entry.bookId === bookId && entry.tabId === reader?.tab.id)
      return { ...state, bookId, readerReady: Boolean(context?.chapter || context?.chapterUid), readerTabId: reader?.tab.id,
        readerContext: context, initiated: initiated.map(entry => entry.requestId) }
    }
    if (message.action === 'seenReplies') {
      await updateExchanges(message.windowId, entries => entries.filter(entry => !message.ids.includes(entry.requestId)))
      return true
    }
    if (message.action === 'reloadReader') {
      const reader = await readingTab(message.windowId)
      if (!reader || reader.tab.id !== message.readerTabId || reader.bookId !== message.bookId) return false
      await chrome.tabs.reload(reader.tab.id)
      return true
    }
    if (message.action === 'settings') {
      const write = settingsWrite.then(async () => {
        const result = await request('/settings', { enabled: message.enabled })
        occasionalNotes = message.enabled
        return result
      })
      settingsWrite = write.catch(() => {})
      return write
    }
    if (message.action === 'modelSettings') return request('/model-settings')
    if (message.action === 'saveModelSettings') return request('/model-settings', message.settings)
    if (message.action === 'testModelSettings') return request('/model-settings/test', message.settings, 12_000)
    if (message.action === 'approveModelRoute') return request('/model-settings/approve', message.approval)
    if (message.action === 'characters') return request('/characters')
    if (message.action === 'characterCaptures') return { entries: await captures(message.windowId) }
    if (message.action === 'removeCharacterCaptures') {
      return updateCaptures(message.windowId, entries => entries.filter(entry => !message.ids.includes(entry.id)))
    }
    if (message.action === 'character') return request(`/characters/${encodeURIComponent(message.id)}`)
    if (message.action === 'saveCharacter') return request('/characters', message.profile)
    if (message.action === 'useCharacter') return request('/characters/active', { id: message.id })
    if (message.action === 'characterResult') return request(`/character-jobs/${encodeURIComponent(message.id)}`)
    if (message.action === 'characterJob') {
      const job = message.job
      if (job.kind === 'memory' && ((await readingTab(message.windowId))?.bookId || '') !== job.bookId) return null
      return request('/character-jobs', job)
    }
    if (message.action === 'chat') {
      const receipt = await sendStatus('chat', message.id)
      if (receipt.accepted) return receipt
      const reader = await readingTab(message.windowId)
      const context = await readingContext(reader)
      const matches = (reader?.bookId || '') === message.bookId && (!reader ||
        reader.tab.id === message.readerTabId && sameChapter(message.context, context))
      if (!matches) throw Object.assign(new Error('Reader destination changed'), { status: 409 })
      await rememberExchange(message.windowId, message.bookId, reader?.tab.id, `chat:${message.id}`).catch(() => {})
      return receiptRequest('/chat?receipt=2', { ...message.context, bookId: message.bookId, id: message.id, content: message.content,
        characterId: message.characterId })
    }
    if (message.action === 'chatStatus') return sendStatus('chat', message.id)
    if (message.action === 'retry') {
      const reader = await readingTab(message.windowId)
      if ((reader?.bookId || '') !== message.bookId) return null
      const result = await receiptRequest('/retry?receipt=2', { requestId: message.requestId, bookId: message.bookId })
      if (result.accepted) await rememberExchange(message.windowId, message.bookId, reader?.tab.id, result.accepted.requestId).catch(() => {})
      return result
    }
    return null
  }

  const bookId = bookIdFromUrl(sender.url)
  if (!bookId || sender.frameId !== 0 || !sender.tab?.id) return null
  if (message.action === 'annotationTarget') {
    const { protocol, activeId, profiles } = await request('/characters')
    if (protocol !== 2) throw incompatible()
    const profile = profiles.find(profile => profile.id === activeId) || profiles.find(profile => profile.id === 'default')
    return profile && { id: profile.id, name: profile.name }
  }
  if (message.action === 'annotationStatus') return sendStatus('annotation', message.id)
  if (message.action === 'annotation') {
    const receipt = await sendStatus('annotation', message.data.id)
    if (receipt.accepted) return receipt
    await rememberExchange(sender.tab.windowId, bookId, sender.tab.id, `annotation:${message.data.id}`).catch(() => {})
    return receiptRequest('/annotation?receipt=2', { ...message.data, bookId })
  }
  if (message.action === 'captureCharacterReference') {
    const { selectedText, bookTitle, chapter, chapterUid } = message.data
    const text = selectedText.trim().slice(0, 900)
    if (!text) return null
    const matches = entry => entry.bookId === bookId && entry.chapter === chapter && entry.text === text &&
      (!entry.chapterUid || !chapterUid || entry.chapterUid === chapterUid)
    const result = await updateCaptures(sender.tab.windowId, entries => {
      if (entries.length >= 4 || entries.some(matches)) return entries
      return [...entries, { id: crypto.randomUUID(), bookId, title: bookTitle.slice(0, 150), chapter, chapterUid, text }]
    })
    return { count: result.entries.length, limit: !result.changed && result.entries.length >= 4 && !result.entries.some(matches) }
  }
  if (message.action === 'reading') {
    if (occasionalNotes === undefined) {
      settingsRead ??= request('/settings').then(settings => {
        // A completed toggle is newer than this cold-start read.
        occasionalNotes ??= settings.enabled
      }).finally(() => { settingsRead = undefined })
      await settingsRead
    }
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
    .catch(error => respond({ ok: false, status: error.status }))
  return true
})
