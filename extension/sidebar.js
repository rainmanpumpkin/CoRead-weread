import { characterEditor } from './characters.js'

const messages = document.getElementById('messages')
const status = document.getElementById('status')
const replyStatus = document.getElementById('reply-status')
const reloadReader = document.getElementById('reload-reader')
const feedback = document.getElementById('feedback')
const chatTarget = document.getElementById('chat-target')
const input = document.getElementById('input')
const send = document.getElementById('send')
const notes = document.getElementById('notes')
const companion = document.getElementById('companion')
const companionName = document.getElementById('companion-name')
const companionAvatar = document.getElementById('companion-avatar')
const pairing = document.getElementById('pairing')
const openModel = document.getElementById('open-model-api')
const pairingForm = document.getElementById('pairing-form')
const pairingToken = document.getElementById('pairing-token')
const pairingFileButton = document.getElementById('pairing-file-button')
const pairingFile = document.getElementById('pairing-file')
const extensionVersion = document.getElementById('extension-version')

extensionVersion.textContent = `当前扩展 v${chrome.runtime.getManifest().version}。`

let windowId
let bookId
let readerTabId
let readerContext
let readerReady
let seenMessageKeys
const announcedRequests = new Set()
let transcript
let reloadTarget
const renderedRows = new Map()
let historyRevision = ''
let refreshing = false
let refreshAgain = false
let settingsPending = false
const drafts = new Map()
let requestVersion = 0
let character
let avatarLoaded = false
let staleWorker = false
let needsPairing = false
let pairingAttempt = false
// Intent order includes the file read, before a token reaches storage.
let tokenSubmission = 0
let tokenWrite = Promise.resolve()

function showStatus(text) {
  if (status.textContent !== text) status.textContent = text
}

function clearReplyStatus() {
  seenMessageKeys = undefined
  if (replyStatus.textContent) replyStatus.textContent = ''
}

function announceReplies(items, initiated = []) {
  if (!seenMessageKeys) {
    seenMessageKeys = new Set(renderedRows.keys())
  }
  if (!items) return
  const updates = []
  const confirmed = []
  for (const message of items) {
    const ours = initiated.includes(message.requestId)
    const seen = seenMessageKeys.has(message.key)
    seenMessageKeys.add(message.key)
    if (message.role !== 'assistant' || message.kind === 'note') continue
    if (ours) confirmed.push(message.requestId)
    if (seen && !ours || announcedRequests.has(message.requestId)) continue
    if (message.requestId) announcedRequests.add(message.requestId)
    const label = message.kind === 'error' ? '回复失败。' : `${message.characterName || '共读搭子'}：`
    updates.push(`${label}${message.content}`)
  }
  if (updates.length) replyStatus.textContent = updates.join('\n')
  if (confirmed.length) void request('seenReplies', { ids: confirmed }).catch(() => {})
}

function showPairingError() {
  showStatus('需要配对令牌')
  if (needsPairing) return
  needsPairing = true
  pairing.open = true
  if (document.activeElement === document.body) pairingToken.focus()
}

async function request(action, data = {}) {
  const reply = await chrome.runtime.sendMessage({ action, windowId, ...data })
  if (!reply?.ok) throw Object.assign(new Error('Receiver unavailable'), { status: reply?.status })
  return reply.data
}

const showModelState = modelApiEditor()

function modelApiEditor() {
  const get = id => document.getElementById(id)
  const dialog = get('model-api')
  const form = get('model-api-form')
  const fields = get('model-api-fields')
  const provider = get('model-provider')
  const base = get('model-base')
  const name = get('model-name')
  const path = get('model-path')
  const keyMode = get('model-key-mode')
  const key = get('model-key')
  const keyWrap = get('model-key-wrap')
  const summary = get('model-api-status')
  const feedback = get('model-api-feedback')
  const save = get('save-model-api')
  const test = get('test-model-api')
  const reload = get('reload-model-api')
  const approve = get('approve-model-api')
  const close = get('close-model-api')
  let current
  let active
  let busy = false
  let conflict = false
  let opening = 0

  function dirty() {
    return current && (provider.value !== current.provider || base.value.trim() !== current.base ||
      name.value.trim() !== current.model || path.value.trim() !== current.path || keyMode.value === 'replace' ||
      (keyMode.value === 'clear' && current.hasKey))
  }

  function render() {
    const canApprove = current && active?.state === 'approval' && active.revision === current.revision && active.route
    const route = active?.route
    const destination = route && `${route.provider} · ${route.model} · ${route.endpoint}${route.hasQuery ? '（查询参数已隐藏）' : ''}`
    const changed = dirty()
    let text = '先设置模型服务商和 API 密钥。'
    if (!current) text = ''
    else if (conflict) text = '设置已在另一处修改。'
    else if (active?.state === 'offline') text = '共读助手未启动。设置后，请运行 npm start。'
    else if (active?.state === 'restart') text = '新设置已保存。请重启共读助手，等待中的请求会保留。'
    else if (canApprove) text = `待确认：${destination}。${changed ? '请保存或撤销表单中的修改，再确认。' : '确认后，等待中的共读请求会发送到此模型。'}`
    else if (active?.state === 'ready') text = `正在使用：${destination}`
    else if (active?.state === 'legacy') text = '当前助手版本无法确认模型。请启动与接收端配套的助手。'
    if (summary.textContent !== text) summary.textContent = text
    keyWrap.hidden = keyMode.value !== 'replace'
    fields.hidden = !current
    const unavailable = !current || conflict
    test.disabled = unavailable
    save.disabled = unavailable || !changed
    fields.disabled = unavailable || busy
    for (const button of [test, save]) button.setAttribute('aria-disabled', String(busy))
    approve.hidden = !canApprove || conflict
    approve.disabled = busy || Boolean(changed)
    reload.disabled = busy
    reload.hidden = Boolean(current) && !conflict && !(canApprove && changed)
  }

  function load(values) {
    current = values
    active = values.active
    if (values.providers) {
      provider.replaceChildren(new Option('按地址自动识别', ''), ...values.providers.map(({ id, label }) => new Option(label, id)))
    }
    provider.value = values.provider
    base.value = values.base
    name.value = values.model
    path.value = values.path
    keyMode.value = 'keep'
    keyMode.options[0].text = values.hasKey ? '保留已存密钥' : '不使用密钥'
    key.value = ''
  }

  async function run(action, data, waiting, done) {
    if (busy) return
    const version = opening
    busy = true
    feedback.textContent = waiting
    render()
    try {
      const result = await request(action, data)
      if (version !== opening) return
      if (result.error) feedback.textContent = result.error
      else done(result)
    } catch (error) {
      if (version !== opening) return
      conflict = error.status === 409
      feedback.textContent = conflict ? '设置已在另一处修改。请重新读取后再试。' : error.status === 401
        ? '请先完成接收端配对。' : '无法读取或更新模型设置。请确认接收端已启动，再重试。'
    } finally {
      if (version === opening) { busy = false; render() }
    }
  }

  function read() {
    if (dirty() && !window.confirm('放弃未保存的模型设置并重新读取？')) return
    return run('modelSettings', {}, '正在读取设置…', values => {
      load(values)
      conflict = false
      feedback.textContent = ''
    })
  }

  function settings() {
    return { revision: current.revision, provider: provider.value, base: base.value, model: name.value, path: path.value,
      keyMode: keyMode.value, key: keyMode.value === 'replace' ? key.value : '' }
  }

  openModel.addEventListener('click', () => {
    current = active = undefined
    busy = conflict = false
    key.value = ''
    opening++
    dialog.showModal()
    read()
  })
  close.addEventListener('click', () => dialog.close())
  dialog.addEventListener('close', () => {
    if (dialog.open) return
    opening++
    key.value = ''
    openModel.focus({ preventScroll: true })
  })
  keyMode.addEventListener('change', () => {
    key.value = ''
    render()
    if (!keyWrap.hidden) key.focus()
  })
  form.addEventListener('input', () => {
    if (!busy && !conflict) feedback.textContent = ''
    render()
  })
  reload.addEventListener('click', read)
  form.addEventListener('submit', event => {
    event.preventDefault()
    if (save.disabled || busy) return
    return run('saveModelSettings', { settings: settings() }, '正在保存…', values => {
      requestVersion++
      load(values)
      feedback.textContent = '已保存。'
      refresh()
    })
  })
  test.addEventListener('click', () => {
    if (test.disabled || busy) return
    return run('testModelSettings', { settings: settings() }, '正在测试连接…', () => {
      feedback.textContent = '测试成功，已收到模型回复。'
    })
  })
  approve.addEventListener('click', () => {
    if (approve.hidden || approve.disabled) return
    return run('approveModelRoute', { approval: { route: active.route.id, revision: current.revision } }, '正在确认…', result => {
      requestVersion++
      active = result.active
      feedback.textContent = '已确认。'
      close.focus()
      refresh()
    })
  })
  return model => {
    if (!dialog.open || !model || busy) return
    if (current && model.savedRevision !== undefined && current.revision !== model.savedRevision) conflict = true
    active = model
    render()
  }
}

function showAvatar(avatar) {
  companionAvatar.hidden = !avatar
  if (avatar) companionAvatar.src = avatar
  else companionAvatar.removeAttribute('src')
}

function setCharacter(next) {
  if (!next) return
  if (character?.id !== next.id || character.revision !== next.revision) {
    character = next
    companionName.textContent = next.name
    companion.setAttribute('aria-label', `${next.name} · 角色设定`)
    avatarLoaded = 'avatar' in next
    showAvatar(next.avatar)
  }
  if (!avatarLoaded && 'avatar' in next) {
    avatarLoaded = true
    showAvatar(next.avatar)
  }
}

const editCharacter = characterEditor(request, profile => {
  requestVersion++
  setCharacter(profile)
  refresh()
}, () => windowId)

function paragraph(text, className = '') {
  const element = document.createElement('p')
  element.className = className
  element.textContent = text
  return element
}

function messageRow(targetBook, message, action, control, progress) {
  const article = document.createElement('article')
  article.className = message.kind === 'note' ? 'note' : message.role
  if (message.role === 'annotation') {
    article.append(paragraph(message.content, 'muted'), paragraph(message.selectedText))
    if (message.userNote) article.append(paragraph(message.userNote, 'muted'))
    if (progress) article.append(paragraph(progress, 'muted'))
    return { article }
  }

  if (message.role === 'assistant') {
    const name = message.characterName || '共读搭子'
    const meta = document.createElement('div')
    meta.className = 'reply-meta'
    meta.append(paragraph(message.kind === 'note' ? `${name} · 页边留言` : name, 'muted'))
    if (action === 'memory') {
      if (!control) {
        control = document.createElement('button')
        control.type = 'button'
        control.className = 'plain'
        control.textContent = '提炼记忆'
        control.addEventListener('click', () => editCharacter({ bookId: targetBook,
          requestId: message.requestId, characterId: message.characterId || 'default' }))
      }
      meta.append(control)
    }
    article.append(meta)
  }
  article.append(paragraph(message.content))
  if (progress) article.append(paragraph(progress, 'muted'))
  if (action === 'retry') {
    control ??= retryButton(targetBook, message.requestId)
    article.append(control)
  }
  return { article, control }
}

function retryButton(targetBook, requestId) {
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = '重试'
  button.setAttribute('aria-label', '重试发送这条消息')
  button.addEventListener('click', async () => {
    if (button.getAttribute('aria-disabled') === 'true') return
    button.setAttribute('aria-disabled', 'true')
    button.setAttribute('aria-busy', 'true')
    button.setAttribute('aria-label', '正在重试')
    button.textContent = '重试中…'
    try {
      await request('retry', { requestId, bookId: targetBook })
      button.textContent = '已接收'
      button.setAttribute('aria-label', '重试已接收')
      button.removeAttribute('aria-busy')
      refresh()
    } catch (error) {
      const label = { 412: '请启动配套助手后重试', 426: '请启动配套接收端后重试' }[error.status] || '重试失败，再试一次'
      button.textContent = label
      button.setAttribute('aria-label', label)
      button.removeAttribute('aria-disabled')
      button.removeAttribute('aria-busy')
    }
  })
  return button
}

function render(state) {
  const changedBook = bookId !== state.bookId
  const atBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 28
  const focused = document.activeElement
  const hadTranscriptFocus = messages.contains(focused)
  if (changedBook) {
    if (bookId !== undefined) {
      drafts.set(bookId, { ...drafts.get(bookId), text: input.value })
      input.value = drafts.get(state.bookId)?.text || ''
      feedback.textContent = drafts.get(state.bookId)?.error || ''
    }
    bookId = state.bookId
    renderedRows.clear()
    messages.replaceChildren()
  }
  const last = state.messages.at(-1)
  if (!last) {
    if (changedBook || renderedRows.size) {
      renderedRows.clear()
      messages.replaceChildren(paragraph(bookId ? '选一段想聊的话，点「共读」。也可以在这里直接说说你的感受。' : '打开微信读书网页版，开始共读。', 'empty'))
      if (hadTranscriptFocus && !focused.isConnected) messages.focus({ preventScroll: true })
    }
    return
  }
  if (!renderedRows.size && !changedBook) messages.replaceChildren()
  const originals = new Map(state.messages.filter(message => message.role !== 'assistant').map(message => [message.requestId, message]))
  const retried = new Set(state.messages.map(message => message.retryOf).filter(Boolean))
  const pending = new Set(state.exchanges?.pending)
  const retryable = state.exchanges && new Set(state.exchanges.retryable)
  const progress = { offline: '已接收 · 等待助手启动', restart: '已接收 · 等待助手重启',
    legacy: '已接收 · 等待配套助手', approval: '已接收 · 等待确认模型',
    unconfigured: '已接收 · 等待配置模型' }[state.agent] || '已接收 · 等待回复'
  const visible = new Set(state.messages.map(message => message.key))
  for (const [key, row] of renderedRows) {
    if (visible.has(key)) continue
    row.article.remove()
    renderedRows.delete(key)
  }
  let next = messages.firstElementChild
  let focus
  let changed = changedBook
  for (const message of state.messages) {
    const original = originals.get(message.requestId)
    const remember = message.role === 'assistant' && !message.kind && (original?.userNote || original?.role === 'user')
    const retry = message.kind === 'error' && message.requestId && (retryable ? retryable.has(message.requestId) : original && !retried.has(message.requestId))
    const action = remember ? 'memory' : retry ? 'retry' : ''
    const actionKey = action && JSON.stringify([action, message.requestId, message.characterId])
    const rowProgress = message.role !== 'assistant' && pending.has(message.requestId) ? progress : ''
    const signature = JSON.stringify([message.role, message.kind, message.content, message.selectedText, message.userNote,
      message.characterName, message.characterId, message.requestId, action, rowProgress])
    let row = renderedRows.get(message.key)
    if (row?.signature !== signature) {
      const control = row?.actionKey === actionKey ? row.control : undefined
      if (control && control === focused) focus = control
      const replacement = { ...messageRow(bookId, message, action, control, rowProgress), signature, actionKey }
      if (row?.article === next) next = next.nextElementSibling
      row?.article.remove()
      renderedRows.set(message.key, replacement)
      row = replacement
      changed = true
    }
    if (row.article !== next) {
      if (row.control === focused) focus = row.control
      messages.insertBefore(row.article, next)
      changed = true
    }
    next = row.article.nextElementSibling
  }
  if (focus) focus.focus({ preventScroll: true })
  else if (hadTranscriptFocus && !focused.isConnected) messages.focus({ preventScroll: true })
  if (changed && (changedBook || (atBottom && last.kind !== 'note'))) messages.scrollTop = messages.scrollHeight
}

function showReloadReader(target) {
  reloadTarget = target
  const hadFocus = document.activeElement === reloadReader
  reloadReader.hidden = !target
  if (!target && hadFocus) messages.focus({ preventScroll: true })
}

function showChatTarget() {
  const draft = drafts.get(bookId)
  const original = draft?.id && input.value.trim() === draft.content
  const name = original ? draft.characterName : character?.name
  const chapter = (original ? draft.context : readerContext)?.chapter
  const label = [name, chapter].filter(Boolean).join(' · ')
  chatTarget.hidden = !label
  if (chatTarget.textContent !== label) chatTarget.textContent = label
}

async function refresh() {
  if (staleWorker) return
  if (refreshing) { refreshAgain = true; return }
  refreshing = true
  const version = requestVersion
  const historyBookId = bookId
  const requestedRevision = historyRevision
  try {
    const state = await request('state', { historyBookId, historyRevision: requestedRevision })
    if (staleWorker || version !== requestVersion) return
    if (!Array.isArray(state.messages) && !(state.historyUnchanged === true && requestedRevision &&
      state.historyRevision === requestedRevision && state.bookId === historyBookId)) {
      throw new Error('Missing conversation history')
    }
    if (pairingAttempt) feedback.textContent = ''
    pairingAttempt = false
    needsPairing = false
    showModelState(state.model)
    const stale = Boolean(state.bookId) && state.readerReady === false
    let text = { ready: '已连接', working: '正在回复…', offline: '请启动共读助手',
      unconfigured: '请在连接设置中配置模型 API', approval: '请在连接设置中确认模型',
      restart: '请重启共读助手', legacy: '请启动与接收端配套的共读助手' }[state.agent] || '正在连接…'
    if (stale && state.agent === 'ready') text = '选段前请刷新阅读页'
    showStatus(text)
    const { bookId: readerBookId, readerTabId: nextTabId } = state
    if (readerBookId !== bookId || nextTabId !== readerTabId) clearReplyStatus()
    readerTabId = nextTabId
    readerContext = state.readerContext
    readerReady = !stale
    showReloadReader(stale && Number.isInteger(readerTabId) ? { bookId: readerBookId, readerTabId } : null)
    if (!settingsPending) {
      notes.disabled = false
      notes.checked = state.enabled
    }
    setCharacter(state.character)
    if (Array.isArray(state.messages)) transcript = state.messages
    render({ ...state, messages: transcript })
    showChatTarget()
    announceReplies(transcript, state.initiated)
    historyRevision = state.historyRevision || ''
    if (!avatarLoaded && character) {
      const requested = character
      const profile = await request('character', { id: requested.id }).catch(() => null)
      if (version === requestVersion && character === requested && profile?.revision === requested.revision) {
        avatarLoaded = true
        showAvatar(profile.avatar)
      }
    }
  } catch (error) {
    if (staleWorker || version !== requestVersion) return
    historyRevision = ''
    clearReplyStatus()
    if (error?.status === 401) {
      showPairingError()
      if (pairingAttempt) feedback.textContent = '配对令牌无效，请重新粘贴或选择令牌文件。'
    } else {
      showStatus(error?.status === 426 ? '请启动与扩展配套的接收端' : error?.status ? `接收端返回错误（HTTP ${error.status}）` : '无法连接本机接收端')
      if (pairingAttempt) feedback.textContent = '令牌已保存，接收端暂时无法连接。'
    }
    pairingAttempt = false
    notes.disabled = true
    showReloadReader(null)
  } finally {
    refreshing = false
    if (refreshAgain) { refreshAgain = false; refresh() }
  }
}

function readerChanged() {
  clearReplyStatus()
  requestVersion++
  refresh()
}

async function submit(event) {
  event.preventDefault()
  const content = input.value.trim()
  if (!content || send.disabled) return
  if (bookId === undefined) {
    feedback.textContent = '尚未连接，草稿已保留。'
    return
  }
  const targetBook = bookId
  const draft = drafts.get(targetBook)
  const sameDraft = draft?.content === content
  if (!sameDraft && targetBook && !readerReady) {
    feedback.textContent = '请先刷新阅读页。草稿已保留。'
    return
  }
  const target = sameDraft ? draft : { id: crypto.randomUUID(), content, characterId: character?.id || 'default',
    characterName: character?.name, readerTabId, context: readerContext, text: input.value }
  send.disabled = true
  send.setAttribute('aria-busy', 'true')
  send.textContent = '发送中…'
  input.readOnly = true
  feedback.textContent = '正在发送…'
  try {
    if (!sameDraft && draft?.id) {
      const previous = await request('chatStatus', { id: draft.id })
      drafts.set(targetBook, { text: target.text })
      if (bookId === targetBook) {
        feedback.textContent = previous.accepted ? '原消息已接收。可再次点击发送这条新消息。'
          : '暂未查到原消息。可再次点击发送修改后的消息。'
      }
      refresh()
      return
    }
    drafts.set(targetBook, target)
    const { id, context, readerTabId, characterId } = target
    const result = await request('chat', { id, content, bookId: targetBook, context, readerTabId, characterId })
    drafts.delete(targetBook)
    if (bookId === targetBook) {
      input.value = ''
      feedback.textContent = result.accepted ? '已接收。' : ''
    }
    refresh()
  } catch (error) {
    const text = {
      401: '需要配对令牌，请先在上方「连接设置」中粘贴令牌。',
      409: '阅读位置已变化。回到原章节可重试；修改草稿可发为新消息。',
      412: '请启动与接收端配套的共读助手。草稿已保留。',
      426: '请启动与扩展配套的接收端。草稿已保留。',
    }[error?.status] || '发送结果未确认。草稿已保留，可再次发送确认。'
    drafts.set(targetBook, { ...(drafts.get(targetBook) || target), text: target.text, error: text })
    if (error?.status === 401 && bookId === targetBook) {
      pairing.open = true
    }
    if (bookId === targetBook) feedback.textContent = text
  } finally {
    input.readOnly = false
    send.disabled = false
    send.removeAttribute('aria-busy')
    send.textContent = '发送'
    showChatTarget()
    if (bookId === targetBook && [document.body, input, send].includes(document.activeElement)) input.focus()
  }
}

document.getElementById('chat').addEventListener('submit', submit)
input.addEventListener('input', showChatTarget)
async function saveToken(read) {
  const submission = ++tokenSubmission
  let raw
  try { raw = await read() }
  catch {
    if (submission === tokenSubmission) feedback.textContent = '无法读取令牌文件，请重试。'
    return
  }
  if (submission !== tokenSubmission) return
  const value = (raw || '').trim()
  if (!value) {
    feedback.textContent = '请先粘贴配对令牌，或选择 .auth-token 文件。'
    pairingToken.focus()
    return
  }
  const write = tokenWrite.then(() => {
    if (submission === tokenSubmission) return chrome.storage.local.set({ authToken: value })
  })
  tokenWrite = write.catch(() => {})
  try { await write }
  catch {
    if (submission === tokenSubmission) feedback.textContent = '未能保存令牌，请重试。'
    return
  }
  if (submission !== tokenSubmission) return
    pairingToken.value = ''
    pairingAttempt = true
    historyRevision = ''
    clearReplyStatus()
    feedback.textContent = '配对令牌已保存，正在重新连接…'
  requestVersion++
  refresh()
}
pairingForm.addEventListener('submit', async event => {
  event.preventDefault()
  await saveToken(() => pairingToken.value)
})
pairingFileButton.addEventListener('click', () => pairingFile.click())
pairingFile.addEventListener('change', async () => {
  const file = pairingFile.files?.[0]
  pairingFile.value = ''
  if (file) await saveToken(() => file.text())
})
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    input.form.requestSubmit()
  }
})
reloadReader.addEventListener('click', async () => {
  if (!reloadTarget || reloadReader.getAttribute('aria-disabled') === 'true') return
  const target = reloadTarget
  reloadReader.setAttribute('aria-disabled', 'true')
  reloadReader.setAttribute('aria-busy', 'true')
  reloadReader.textContent = '正在刷新…'
  let text
  try {
    await request('reloadReader', target)
    text = '已请求刷新阅读页。'
  } catch {
    text = '未能刷新，请回到原阅读页重试，或手动刷新阅读页。'
  } finally {
    if (reloadTarget?.readerTabId === target.readerTabId && reloadTarget.bookId === target.bookId) feedback.textContent = text
    reloadReader.removeAttribute('aria-disabled')
    reloadReader.removeAttribute('aria-busy')
    reloadReader.textContent = '刷新阅读页'
    refresh()
  }
})

notes.addEventListener('change', async () => {
  const enabled = notes.checked
  settingsPending = true
  requestVersion++
  notes.disabled = true
  try {
    await request('settings', { enabled })
    feedback.textContent = ''
  } catch {
    notes.checked = !enabled
    feedback.textContent = '未能保存留言设置，请重试'
  } finally {
    settingsPending = false
    refresh()
  }
})

// Chrome can load a new sidebar before it restarts the extension worker.
async function start() {
  const [window, reply] = await Promise.all([
    chrome.windows.getCurrent(), chrome.runtime.sendMessage({ action: 'version' }).catch(() => null),
  ])
  windowId = window.id
  staleWorker = !reply?.ok || reply.data?.protocol !== 2
  if (staleWorker) {
    status.textContent = '请重新加载扩展'
    feedback.textContent = '请在 chrome://extensions 重新加载 CoRead。'
    return
  }
  chrome.tabs.onActivated.addListener(info => {
    if (info.windowId === windowId) readerChanged()
  })
  chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
    if (tab.windowId !== windowId || !tab.active || (!change.url && change.status !== 'loading')) return
    // Chapter links can change the fragment without leaving the book.
    const readerUrl = `https://weread.qq.com/web/reader/${bookId}`
    const page = change.url?.split(/[?#]/u, 1)[0]
    if (change.status === 'loading' || !bookId || (page !== readerUrl && page !== `${readerUrl}/`)) readerChanged()
  })
  refresh()
  setInterval(refresh, 1_000)
}

start()
