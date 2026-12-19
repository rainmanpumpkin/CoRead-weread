import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { fixtureDocument, event, deferred } from './test-fixtures.mjs'

const script = readFileSync(new URL('./content.js', import.meta.url), 'utf8')
const hook = readFileSync(new URL('./page_hook.js', import.meta.url), 'utf8')

test('an open reader survives missing, invalidated or disconnected extension messaging', async () => {
  const actions = []
  const runtime = { onMessage: { addListener() {} }, sendMessage: async message => actions.push(message.action) }
  const eventHandlers = new Map()
  const browser = {
    chrome: { runtime }, crypto: { randomUUID: () => 'view' },
    location: { pathname: '/web/reader/book', hash: '#chapter' },
    document: { addEventListener: (name, handler) => eventHandlers.set(name, handler), querySelectorAll: () => [], querySelector: () => null, visibilityState: 'visible' },
    window: { addEventListener: (name, handler) => eventHandlers.set(name, handler) },
    MutationObserver: class { observe() {} }, setInterval: handler => eventHandlers.set('heartbeat', handler),
  }
  runInNewContext(script, browser)
  const readingEvents = ['visibilitychange', 'heartbeat', 'pagehide']
  for (const event of readingEvents) eventHandlers.get(event)()
  assert.deepEqual(actions, ['reading', 'reading', 'reading'])
  for (const chrome of [undefined, {}, { runtime: {} },
    { runtime: { sendMessage() { throw new Error('Extension context invalidated.') } } },
    { runtime: { sendMessage: async () => { throw new Error('Receiving end does not exist.') } } }]) {
    browser.chrome = chrome
    for (const event of readingEvents) assert.doesNotThrow(eventHandlers.get(event))
    await new Promise(resolve => setImmediate(resolve))
  }
})

function reader() {
  const document = fixtureDocument()
  const timers = new Map()
  let nextTimer = 0
  const setTimeout = fn => { timers.set(++nextTimer, fn); return nextTimer }
  const handlers = new Map()
  const requests = []
  const selections = []
  const received = []
  const clipboard = []
  let annotationReply
  let characterId = 'first'
  let accepted = null
  const location = { pathname: '/web/reader/book', hash: '#chapter', origin: 'https://weread.qq.com' }
  const window = {
    addEventListener(type, fn) { handlers.set(type, fn) },
    navigation: { addEventListener(type, fn) { handlers.set(type, fn) } },
    dispatchEvent(event) { requests.push(event.detail); handlers.get(event.type)(event) },
    postMessage(data) { selections.push(data) },
  }
  const copy = { getClientRects: () => [1], click() {} }
  const toolbar = document.createElement('toolbar')
  toolbar.getClientRects = () => [1]
  document.body.append(toolbar)
  const title = { textContent: '同名章', getClientRects: () => [1] }
  let selection = ''
  const create = document.createElement
  Object.assign(document, {
    title: 'Synthetic book', addEventListener() {},
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === '.reader_toolbar_itemContainer') return [toolbar]
      if (selector.endsWith(' .wr_copy')) return [copy]
      return [title]
    },
    getSelection: () => ({ toString: () => selection }),
    createElement(tag) {
      const node = create(tag)
      node.getClientRects = () => [{ left: 8, bottom: 8 }]
      node.getBoundingClientRect = () => node.getClientRects()[0]
      node.style = {}
      if (tag === 'div') {
        node.append(create('p'), create('textarea'), create('[role="status"]'), create('button'), create('button'), create('button'))
      }
      return node
    },
    execCommand(command) { clipboard.push(command); return true },
  })
  let id = 0
  const navigator = { clipboard: { async writeText(text) { clipboard.push(text) } } }
  const sandbox = {
    document, window, location, navigator, URL, innerHeight: 750, innerWidth: 900,
    setTimeout, clearTimeout: id => timers.delete(id), setInterval() {},
    crypto: { randomUUID: () => `id-${++id}` }, CustomEvent: class { constructor(type, { detail }) { this.type = type; this.detail = detail } },
    MutationObserver: class { observe() {} }, chrome: { runtime: {
      id: 'synthetic', onMessage: { addListener() {} }, async sendMessage(message) {
        received.push(message)
        if (message.action === 'annotationTarget') return { ok: true, data: { id: characterId } }
        if (message.action === 'annotationStatus') return { ok: true, data: { accepted } }
        if (message.action === 'annotation' && annotationReply) return annotationReply
        return { ok: true, data: { count: 1 } }
      },
    } },
  }
  runInNewContext(hook, sandbox)
  runInNewContext(script, sandbox)
  return {
    clipboard, copy, document, location, navigator, received, requests, selections,
    show: () => toolbar.firstElementChild.click(event()),
    annotationResult(reply) { annotationReply = reply },
    activate(id) { characterId = id },
    accept(receipt) { accepted = receipt },
    select(text) { selection = text },
    popup: () => document.body.children.find(node => node.id === 'coread-popup'),
    navigate(pathname) {
      const from = { url: location.origin + location.pathname + location.hash }
      location.pathname = pathname
      handlers.get('currententrychange')({ from })
    },
    deliver(data) { handlers.get('message')({ source: window, origin: location.origin, data }) },
    expire() { for (const timer of [...timers.values()]) timer() },
  }
}

test('capture and send cannot carry a selection into a different book or same-titled chapter', async () => {
  for (const change of ['pathname', 'hash', 'away and back']) for (const timing of ['copy pending', 'popup open']) {
    const tab = reader()
    tab.copy.click = () => tab.navigator.clipboard.writeText('selected canvas passage')
    const show = tab.show()
    const go = () => {
      if (change === 'away and back') {
        const before = tab.location.pathname
        tab.navigate(`${before}-new`)
        tab.navigate(before)
      }
      else tab.location[change] += '-new'
    }
    if (timing === 'copy pending') go()
    tab.deliver(tab.selections[0])
    await show
    if (timing === 'copy pending') {
      assert.equal(tab.popup(), undefined)
    } else {
      const popup = tab.popup()
      const [capture, , send] = popup.querySelectorAll('button')
      go()
      await capture.click()
      await send.click()
      assert.match(popup.querySelector('[role="status"]').textContent, /重新选段/u)
    }
    assert.deepEqual(tab.received, [])
  }
})

test('late Copy results cannot satisfy a new request and ordinary Copy stays untouched', async () => {
  for (const clipboard of ['writeText', 'execCommand']) {
    const tab = reader()
    tab.copy.click = () => {
      if (clipboard === 'writeText') return tab.navigator.clipboard.writeText('canvas passage')
      tab.document.activeElement = Object.assign(tab.document.createElement('textarea'), {
        matches: () => true, value: 'canvas passage', selectionStart: 0, selectionEnd: 14,
      })
      return tab.document.execCommand('copy')
    }
    const first = tab.show()
    assert.equal(tab.selections[0].text, 'canvas passage')
    assert.deepEqual(tab.clipboard, [])
    await tab.navigator.clipboard.writeText('ordinary copy')
    tab.document.execCommand('copy')
    assert.deepEqual(tab.clipboard, ['ordinary copy', 'copy'])
    tab.expire()
    await first
    const next = tab.show()
    tab.deliver(tab.selections[0])
    await Promise.resolve()
    assert.equal(tab.popup(), undefined)
    tab.deliver(tab.selections[1])
    await next
    const popup = tab.popup()
    assert.equal(popup.querySelector('p').textContent, 'canvas passage')
    await popup.querySelectorAll('button')[0].click()
    assert.equal(tab.received[0].action, 'captureCharacterReference')
    assert.equal(tab.received[0].data.chapterUid, 'chapter')
  }
  const tab = reader()
  tab.select('DOM text')
  const show = tab.show()
  tab.navigate(tab.location.pathname)
  await show
  assert.equal(tab.requests.length, 0)
  await tab.popup().querySelectorAll('button')[2].click()
  assert.deepEqual(tab.received.map(({ action }) => action), ['openPanel', 'annotationTarget', 'annotation'])
})

test('Escape preserves the passage and note during IME composition and returns focus on dismissal', async () => {
  const tab = reader()
  tab.select('DOM text')
  await tab.show()
  const popup = tab.popup()
  const note = popup.querySelector('textarea')
  note.value = '还在输入的想法'
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    popup.keydown(event({ key: 'Escape', ...composition, preventDefault() { assert.fail('IME Escape was intercepted') } }))
    assert.ok(tab.popup() === popup, 'The passage popup remains open')
    assert.equal(note.value, '还在输入的想法')
    assert.ok(tab.document.activeElement === note, 'The passage note retains focus')
  }
  popup.keydown(event({ key: 'Escape' }))
  assert.equal(tab.popup(), undefined)
  assert.equal(tab.document.activeElement.className, 'toolbarItem coread-toolbar-btn')
})

test('a pairing challenge on first share leaves the passage ready for an explicit retry', async () => {
  const tab = reader()
  tab.select('DOM text')
  await tab.show()
  const popup = tab.popup()
  const note = popup.querySelector('textarea')
  const status = popup.querySelector('[role="status"]')
  const send = popup.querySelectorAll('button')[2]
  note.value = '读者的想法'
  tab.annotationResult({ ok: false, status: 401 })
  await send.click()
  assert.match(status.textContent, /侧栏.*连接设置.*再.*发送/u)
  assert.equal(note.value, '读者的想法')
  assert.equal(note.readOnly, false)
  assert.equal(send.disabled, false)

  tab.annotationResult({ ok: true })
  tab.activate('second')
  await send.click()
  assert.equal(tab.popup(), undefined)
  const attempts = tab.received.filter(({ action }) => action === 'annotation')
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0].data.characterId, 'first')
  assert.deepEqual(attempts[0].data, attempts[1].data)
})

test('editing a sent note checks the original receipt and cannot reuse its ID', async () => {
  for (const committed of [false, true]) {
    const tab = reader()
    tab.select('DOM text')
    await tab.show()
    const popup = tab.popup()
    const note = popup.querySelector('textarea')
    const [capture, , send] = popup.querySelectorAll('button')
    const waiting = deferred()
    tab.annotationResult(waiting.promise)
    note.value = 'first note'
    const attempt = send.click()
    await capture.click()
    await send.click()
    waiting.resolve({ ok: false })
    await attempt
    const annotations = () => tab.received.filter(({ action }) => action === 'annotation').map(({ data }) => data)
    assert.equal(annotations().length, 1)
    assert.ok(!tab.received.some(({ action }) => action === 'captureCharacterReference'))

    tab.accept(committed ? { requestId: `annotation:${annotations()[0].id}` } : null)
    note.value = 'changed note'
    tab.activate('second')
    tab.annotationResult({ ok: true })
    await send.click()
    assert.equal(annotations().length, 1)
    await send.click()
    assert.equal(tab.popup(), undefined)
    const [original, changed] = annotations()
    assert.notEqual(original.id, changed.id)
    assert.deepEqual([changed.userNote, changed.characterId], ['changed note', 'second'])
  }
})
