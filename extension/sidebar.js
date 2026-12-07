const messages = document.getElementById('messages')
const status = document.getElementById('status')
const feedback = document.getElementById('feedback')
const input = document.getElementById('input')
const send = document.getElementById('send')
const notes = document.getElementById('notes')

let windowId
let bookId
let renderedKeys = ''
let refreshing = false
let refreshAgain = false
let settingsPending = false
const drafts = new Map()
let requestVersion = 0

async function request(action, data = {}) {
  const reply = await chrome.runtime.sendMessage({ action, windowId, ...data })
  if (!reply?.ok) throw new Error('Receiver unavailable')
  return reply.data
}

function paragraph(text, className = '') {
  const element = document.createElement('p')
  element.className = className
  element.textContent = text
  return element
}

function render(state) {
  const keys = JSON.stringify([state.bookId, ...state.messages.map(message => message.key)])
  if (keys === renderedKeys) return
  const changedBook = bookId !== state.bookId
  const atBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 28
  const last = state.messages.at(-1)
  const retried = new Set(state.messages.map(message => message.retryOf).filter(Boolean))
  renderedKeys = keys
  if (changedBook && bookId !== undefined) {
    drafts.set(bookId, { ...drafts.get(bookId), text: input.value })
    input.value = drafts.get(state.bookId)?.text || ''
    feedback.textContent = drafts.get(state.bookId)?.error || ''
  }
  bookId = state.bookId
  messages.replaceChildren()
  if (!last) {
    messages.append(paragraph(bookId ? '选一段想聊的话，点「共读」。也可以在这里直接说说你的感受。' : '打开微信读书网页版，开始共读。', 'empty'))
    return
  }
  for (const message of state.messages) {
    const article = document.createElement('article')
    article.className = message.kind === 'note' ? 'note' : message.role
    if (message.role === 'annotation') {
      article.append(paragraph(message.content, 'muted'), paragraph(message.selectedText))
      if (message.userNote) article.append(paragraph(message.userNote, 'muted'))
    } else {
      if (message.kind === 'note') article.append(paragraph('页边留言', 'muted'))
      article.append(paragraph(message.content))
      if (message.kind === 'error' && message.requestId && !retried.has(message.requestId)) {
        const original = state.messages.find(item => item.role !== 'assistant' && item.requestId === message.requestId)
        if (original) {
          const retry = document.createElement('button')
          retry.type = 'button'
          retry.textContent = '重试'
          retry.addEventListener('click', async () => {
            retry.disabled = true
            try {
              await request('retry', { requestId: message.requestId, bookId })
              feedback.textContent = ''
              refresh()
            } catch {
              feedback.textContent = '重试失败，请确认 CoRead 已启动'
              retry.disabled = false
            }
          })
          article.append(retry)
        }
      }
    }
    messages.append(article)
  }
  if (changedBook || (atBottom && last.kind !== 'note')) messages.scrollTop = messages.scrollHeight
}

async function refresh() {
  if (refreshing) { refreshAgain = true; return }
  refreshing = true
  const version = requestVersion
  try {
    const state = await request('state')
    if (version !== requestVersion) return
    const text = { ready: '已连接', working: '正在回复…', offline: '请启动共读助手' }[state.agent]
    if (status.textContent !== text) status.textContent = text
    if (!settingsPending) {
      notes.disabled = false
      notes.checked = state.enabled
    }
    render(state)
  } catch {
    status.textContent = '未连接，请启动本地接收端'
    notes.disabled = true
  } finally {
    refreshing = false
    if (refreshAgain) { refreshAgain = false; refresh() }
  }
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
  const id = draft?.content === content ? draft.id : crypto.randomUUID()
  drafts.set(targetBook, { id, content, text: input.value })
  send.disabled = true
  input.readOnly = true
  feedback.textContent = '正在发送…'
  try {
    await request('chat', { id, content, bookId: targetBook })
    drafts.delete(targetBook)
    if (bookId === targetBook) {
      input.value = ''
      feedback.textContent = ''
    }
    refresh()
  } catch {
    const error = '发送失败，草稿已保留。请重新发送。'
    drafts.get(targetBook).error = error
    if (bookId === targetBook) feedback.textContent = error
  } finally {
    input.readOnly = false
    send.disabled = false
    input.focus()
  }
}

document.querySelector('form').addEventListener('submit', submit)
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    input.form.requestSubmit()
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
    feedback.textContent = '未能保存留言偏好，请重试'
  } finally {
    settingsPending = false
    refresh()
  }
})

chrome.windows.getCurrent().then(window => {
  windowId = window.id
  refresh()
  setInterval(refresh, 1_000)
})
