import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const script = readFileSync(new URL('./content.js', import.meta.url), 'utf8')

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
