import { characterEditor } from './characters.js'

const messages = document.getElementById('messages')
const status = document.getElementById('status')
const reloadReader = document.getElementById('reload-reader')
const feedback = document.getElementById('feedback')
const input = document.getElementById('input')
const send = document.getElementById('send')
const notes = document.getElementById('notes')
const companion = document.getElementById('companion')
const companionName = document.getElementById('companion-name')
const companionAvatar = document.getElementById('companion-avatar')
const pairing = document.getElementById('pairing')
const pairingForm = document.getElementById('pairing-form')
const pairingToken = document.getElementById('pairing-token')
const pairingFileButton = document.getElementById('pairing-file-button')
const pairingFile = document.getElementById('pairing-file')
const extensionVersion = document.getElementById('extension-version')

extensionVersion.textContent = `当前扩展 v${chrome.runtime.getManifest().version}。`

let windowId
let bookId
let renderedKeys = ''
let refreshing = false
let refreshAgain = false
let settingsPending = false
const drafts = new Map()
let requestVersion = 0
let character
let avatarLoaded = false

async function request(action, data = {}) {
  const reply = await chrome.runtime.sendMessage({ action, windowId, ...data })
  if (!reply?.ok) throw Object.assign(new Error('Receiver unavailable'), { status: reply?.status })
  return reply.data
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

function render(state) {
  const keys = JSON.stringify([state.bookId, ...state.messages.map(message => message.key)])
  if (keys === renderedKeys) return
  const changedBook = bookId !== state.bookId
  const atBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 28
  const last = state.messages.at(-1)
  const originals = new Map(state.messages.filter(message => message.role !== 'assistant').map(message => [message.requestId, message]))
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
      const original = originals.get(message.requestId)
      if (message.role === 'assistant') {
        const name = message.characterName || '共读搭子'
        const meta = document.createElement('div')
        meta.className = 'reply-meta'
        meta.append(paragraph(message.kind === 'note' ? `${name} · 页边留言` : name, 'muted'))
        if (!message.kind && (original?.userNote || original?.role === 'user')) {
          const remember = document.createElement('button')
          remember.type = 'button'
          remember.className = 'plain'
          remember.textContent = '提炼记忆'
          remember.addEventListener('click', () => editCharacter({ bookId: state.bookId,
            requestId: message.requestId, characterId: message.characterId || 'default' }))
          meta.append(remember)
        }
        article.append(meta)
      }
      article.append(paragraph(message.content))
      if (message.kind === 'error' && message.requestId && !retried.has(message.requestId)) {
        if (originals.has(message.requestId)) {
          const retry = document.createElement('button')
          retry.type = 'button'
          retry.textContent = '重试'
          retry.setAttribute('aria-label', '重试发送这条消息')
          retry.addEventListener('click', async () => {
            if (retry.disabled) return
            retry.disabled = true
            retry.setAttribute('aria-busy', 'true')
            retry.textContent = '重试中…'
            try {
              await request('retry', { requestId: message.requestId, bookId })
              feedback.textContent = ''
              refresh()
            } catch {
              feedback.textContent = '重试失败，请确认共读助手已启动'
              retry.disabled = false
              retry.removeAttribute('aria-busy')
              retry.textContent = '重试'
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
    if (feedback.textContent.startsWith('配对令牌已保存')) feedback.textContent = ''
    const stale = Boolean(state.bookId) && state.readerReady === false
    let text = { ready: '已连接', working: '正在回复…', offline: '请启动共读助手' }[state.agent] || '正在连接…'
    if (stale && state.agent === 'ready') text = '选段前请刷新阅读页'
    if (status.textContent !== text) status.textContent = text
    reloadReader.hidden = !stale
    if (!settingsPending) {
      notes.disabled = false
      notes.checked = state.enabled
    }
    setCharacter(state.character)
    render(state)
    if (!avatarLoaded && character) {
      const requested = character
      const profile = await request('character', { id: requested.id }).catch(() => null)
      if (character === requested && profile?.revision === requested.revision) {
        avatarLoaded = true
        showAvatar(profile.avatar)
      }
    }
  } catch (error) {
    if (error?.status === 401) {
      status.textContent = '需要配对令牌'
      if (pairing.hidden) {
        pairing.hidden = false
        pairing.open = true
        pairingToken.focus()
      }
    } else {
      status.textContent = '未连接，请先启动共读助手'
    }
    notes.disabled = true
    reloadReader.hidden = true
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
  const sameDraft = draft?.content === content
  const id = sameDraft ? draft.id : crypto.randomUUID()
  const characterId = sameDraft ? draft.characterId : character?.id
  drafts.set(targetBook, { id, content, characterId, text: input.value })
  send.disabled = true
  send.setAttribute('aria-busy', 'true')
  send.textContent = '发送中…'
  input.readOnly = true
  feedback.textContent = '正在发送…'
  try {
    await request('chat', { id, content, bookId: targetBook, characterId })
    drafts.delete(targetBook)
    if (bookId === targetBook) {
      input.value = ''
      feedback.textContent = ''
    }
    refresh()
  } catch (error) {
    const text = error?.status === 401 ? '需要配对令牌，请先在上方「连接设置」中粘贴令牌。' : '发送失败，草稿已保留，请再发一次。'
    drafts.get(targetBook).error = text
    if (error?.status === 401) {
      pairing.hidden = false
      pairing.open = true
    }
    if (bookId === targetBook) feedback.textContent = text
  } finally {
    input.readOnly = false
    send.disabled = false
    send.removeAttribute('aria-busy')
    send.textContent = '发送'
    input.focus()
  }
}

document.getElementById('chat').addEventListener('submit', submit)
const cleanToken = value => value.replace(/[\s\u200b-\u200d\ufeff"'`]/gu, '')
async function saveToken(raw) {
  const value = cleanToken(raw || '')
  if (!value) {
    feedback.textContent = '请先粘贴配对令牌，或选择 .auth-token 文件。'
    pairingToken.focus()
    return
  }
  await chrome.storage.local.set({ authToken: value })
  pairingToken.value = ''
  pairing.hidden = true
  feedback.textContent = '配对令牌已保存，正在重新连接…'
  refresh()
}
pairingForm.addEventListener('submit', async event => {
  event.preventDefault()
  await saveToken(pairingToken.value)
})
pairingFileButton.addEventListener('click', () => pairingFile.click())
pairingFile.addEventListener('change', async () => {
  const file = pairingFile.files?.[0]
  pairingFile.value = ''
  if (file) await saveToken(await file.text())
})
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    input.form.requestSubmit()
  }
})
reloadReader.addEventListener('click', async () => {
  if (reloadReader.disabled) return
  reloadReader.disabled = true
  reloadReader.setAttribute('aria-busy', 'true')
  reloadReader.textContent = '正在刷新…'
  try {
    await request('reloadReader')
    feedback.textContent = '已刷新阅读页。'
  } catch {
    feedback.textContent = '未能刷新，请手动刷新阅读页。'
  } finally {
    reloadReader.disabled = false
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

chrome.windows.getCurrent().then(window => {
  windowId = window.id
  refresh()
  setInterval(refresh, 1_000)
})

// A changed sidebar file can load while Chrome still runs the previous
// background worker, which silently lacks the token header. Ask the worker
// whether it is the new one; if not, say so instead of showing a bare 401.
chrome.runtime.sendMessage({ action: 'version' }).then(reply => {
  if (reply?.ok && reply.data?.token === true) return
  status.textContent = '请重新加载扩展'
  feedback.textContent = '扩展已在磁盘上更新，请在 chrome://extensions 重新加载 CoRead。'
  pairing.hidden = false
}).catch(() => {})
